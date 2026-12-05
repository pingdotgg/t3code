import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { AudioPreview } from "../files/AudioPreview";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { RegistryContext } from "@effect/atom-react";
import {
  ComposerContextId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProjectedTurnItem,
  type ServerProvider,
  type WorktreeSetupSnapshot,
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
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import "~/index.css";

import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";
import { timelineGapDevApi } from "./TimelineGapRecorder";
import { LayoutPaneContext, type LayoutPaneState } from "../../layout/layoutPaneContext";
import { ScrollToEndButton } from "./TimelineOverlays";
import { useTimelineFollow } from "./useTimelineFollow";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { TimelineApprovalCard } from "./TimelinePendingApprovalRow";
import { usePendingThreadRequests } from "./usePendingThreadRequests";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import {
  THOUGHT_PREVIEW_MAX_LENGTH,
  THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  thoughtPreviewMarkdown,
} from "./TimelineWorkEntryRow.logic";
import { wordsHast } from "~/markdown/wordsHast";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { toastManager } from "../ui/toast";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { CitedHistory } from "./citationProcedure";
import type { TimelineNavigation, TimelineViewport } from "./timelineViewport";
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
    {
      targetEnvironment: "paired-machine",
      href: "/paired-machine/older-thread",
      refresh: true,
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

  it.each([{}, { detail: "printf …", detailTruncated: true }])(
    "opens a background command notice and shows the recovered command (%j)",
    async (wireDetail) => {
      const prefix = `printf '${"x".repeat(71)}`;
      const summary = `Command "${prefix}…" finished`;
      const command = `${prefix} done'`;
      const notice = v2Item("notification", {
        source: { kind: "command" },
        summary,
        outcome: "completed",
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
        ...wireDetail,
      });
      const item = (notice as { item: object }).item;
      setup();
      environmentQuery.error = null;
      environmentQuery.data = { item: { ...item, detail: command } };
      await using screen = await renderTimeline([
        work("command-notice", {
          tone: "info",
          itemType: "notification",
          label: summary,
          projectedItem: notice,
          structuredPayload: item,
        }),
      ]);
      await click(screen.button(summary));
      expect(screen.text()).toContain(command);
    },
  );

  // Layer 6's expanded rows are 28 px: eleven sit just past the 18rem cap, as main's thirteen at 24 px.
  it.each([11, 20])("only scrolls groups well above the height cap (%i tools)", async (count) => {
    await using screen = await renderTimeline(
      Array.from({ length: count }, (_, index) =>
        work(`tool-${index}`, {
          tone: "tool",
          itemType: "dynamic_tool",
          label: `Tool ${index}`,
          toolLifecycleStatus: "completed",
        }),
      ),
    );
    await click(
      screen.container.querySelector<HTMLElement>('[data-timeline-row-kind="work-toggle"] button')!,
    );
    const group = screen.container.querySelector<HTMLElement>("[data-tool-group-scroll]")!;
    const shouldScroll = count === 20;
    await vi.waitFor(() => {
      expect(group.scrollHeight).toBeGreaterThanOrEqual(count * 24);
      expect(group.scrollHeight > group.clientHeight).toBe(shouldScroll);
    });
  });

  it("settles an expanded group whose scrollHeight rounds 1px above its clientHeight", async () => {
    // Under 105% page zoom the rows' fractional height made Chromium report 313/312 for a
    // content-sized group (and 313/288 without the allowance). Pin that rounding here.
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    Object.defineProperty(Element.prototype, "scrollHeight", {
      configurable: true,
      get(this: Element) {
        const height = scrollHeight.get!.call(this) as number;
        return this.hasAttribute("data-tool-group-scroll") ? height + 1 : height;
      },
    });
    onTestFinished(() => {
      Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
    });
    await using screen = await renderTimeline(
      Array.from({ length: 13 }, (_, index) =>
        work(`tool-${index}`, {
          tone: "tool",
          itemType: "dynamic_tool",
          label: `Tool ${index}`,
          toolLifecycleStatus: "completed",
        }),
      ),
    );
    await click(
      screen.container.querySelector<HTMLElement>('[data-timeline-row-kind="work-toggle"] button')!,
    );
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector<HTMLElement>("[data-tool-group-scroll]")?.clientHeight,
      ).toBeGreaterThan(0);
    });
    expect(screen.text()).not.toContain("Maximum update depth exceeded");
  });

  it("wraps a clipped notice in place and collapses it again", async () => {
    const notice = "MCP client failed to start. ".repeat(14).trim();
    const projectedItem = v2Item("system_notice", { message: notice, level: "warning" });
    await using screen = await renderTimeline([
      work("notice", {
        tone: "info",
        itemType: "system_notice",
        sourceActivityKind: "runtime.warning",
        label: notice,
        projectedItem,
        structuredPayload: (projectedItem as { item: unknown }).item,
      }),
    ]);
    const row = screen.button(notice);
    const collapsedHeight = row.getBoundingClientRect().height;
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(row.getBoundingClientRect().height).toBeGreaterThan(collapsedHeight);
    expect(screen.text().split(notice)).toHaveLength(2);
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.getBoundingClientRect().height).toBe(collapsedHeight);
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
    // Bootstrap can reach the estimated bottom before its rows are measured and
    // interactive. Let it finish before recording the position we want to keep.
    await vi.waitFor(() => {
      const button = heading.element();
      const rect = button.getBoundingClientRect();
      expect(
        button.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
        ),
      ).toBe(true);
      expect(button.checkVisibility({ opacityProperty: true })).toBe(true);
      expect(props.listRef.current!.getState().sizes.has("entry-final")).toBe(true);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    expect(viewport.scrollTop).toBeGreaterThan(0);
    const top = heading.element().getBoundingClientRect().top;
    const height = viewport.scrollHeight;
    const fadedRowIds: string[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    document.addEventListener(
      "animationstart",
      (event) => {
        if (event.animationName !== "timeline-fold-reveal" || !(event.target instanceof Element))
          return;
        const row = event.target.querySelector("[data-timeline-row-id]");
        fadedRowIds.push(row?.getAttribute("data-timeline-row-id") ?? "");
      },
      { signal: listening.signal },
    );
    await heading.click();
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(height + 500);
      expect(heading.element().getBoundingClientRect().top).toBeCloseTo(top, 0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        500,
      );
    });
    await vi.waitFor(() => {
      // The redesign draws the revealed work step as its own row, so it fades in too.
      expect(fadedRowIds).toEqual(["entry-progress", "work-step"]);
      expect(viewport.querySelector("[data-fold-reveal]")).toBeNull();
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
        task("follow-up", "completed", "Follow-up explanation"),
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
        expect(screen.text()).toContain("Follow-up explanation");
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
      <div>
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
      </div>,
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
      // The redesigned tooltip puts the model and the instance name on their own lines.
      expect(text).toContain("GPT-5.4Work Codex");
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
  it("opens a web search result in the thread's Browser when links open in T3 Code", async () => {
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

  it("keeps a standalone tool row expanded across thread switches", async () => {
    setup();
    const props = baseProps();
    const entries = [
      work("standalone-tool", {
        label: "Ran command",
        tone: "tool",
        itemType: "command_execution",
        command: "npm test",
        detail: "STANDALONE_TOOL_DETAIL",
      }),
    ];
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const toggle = screen.getByRole("button", { name: /npm test/ });
    await toggle.click();
    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-other`}
        timelineEntries={[message("Other thread")]}
      />,
    );
    await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries} />);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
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

  it("shows the empty-response fallback when a whitespace-only reply finishes streaming", async () => {
    const props = baseProps();
    const timeline = (streaming: boolean) => (
      <MessagesTimeline
        {...props}
        timelineEntries={[message("\n", { role: "assistant", streaming })]}
      />
    );
    await using screen = await renderElement(timeline(true));
    expect(screen.text()).not.toContain("(empty response)");
    await screen.rerender(timeline(false));
    await expect.element(screen.getByText("(empty response)", { exact: true })).toBeVisible();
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

  it("reports missing slots even when no buffered rows remain mounted", async () => {
    setup();
    const props = baseProps();
    const entries = Array.from({ length: 120 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `gap-${index}`),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const snapshot = () =>
      timelineGapDevApi.checkGapsNow().find((report) => report.threadKey === props.routeThreadKey)!;
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 119:"));
    // The recorder is a lazy chunk; it measures once it has mounted.
    await vi.waitFor(() => expect(snapshot()).toBeDefined());
    const state = props.listRef.current!.getState();
    const slots = Array.from({ length: state.endBuffered - state.startBuffered + 1 }, (_, i) => {
      const index = state.startBuffered + i;
      const slot = state.elementAtIndex(index)!;
      return { index, slot, parent: slot.parentNode!, next: slot.nextSibling };
    });
    expect(snapshot().findings).toEqual([]);
    const viewport = props.listRef.current!.getScrollableNode()!;
    expect(Math.abs(snapshot().listScroll! - viewport.scrollTop)).toBeLessThan(2);
    try {
      for (const { slot } of slots) slot.remove();
      const report = snapshot();
      expect(report.rows).toEqual([]);
      expect(report.findings!.filter((finding) => finding.type === "missing-slot")).toHaveLength(
        slots.length,
      );
      expect(report.missingRows!.map((row) => row.index)).toEqual(slots.map(({ index }) => index));
      expect(report.missingRows![0]).toMatchObject({
        reason: "no slot mounted for a row in range",
        inBufferedRange: true,
        key: state.data[state.startBuffered].id,
      });
      expect(report.slots!.some((slot) => slot.key === state.data[0].id)).toBe(true);
    } finally {
      for (const { slot, parent, next } of slots.toReversed()) parent.insertBefore(slot, next);
    }
    expect(snapshot().findings).toEqual([]);
  });

  it("reports a blank stretch that heals before the delayed gap checks look", async () => {
    setup();
    localStorage.removeItem("t3dev:timeline-gap-reports");
    using _timers = fakeTimers();
    const props = baseProps();
    const entries = Array.from({ length: 120 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `flash-${index}`),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const blankReports = () =>
      timelineGapDevApi
        .gapReports()
        .filter(
          (report): report is { phase: string; durationMs: number; missingRows: unknown[] } =>
            (report as { phase?: string }).phase === "blank stretch",
        );
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 119:"));
    // The recorder is a lazy chunk; it samples once it has mounted.
    await vi.waitFor(() => expect(timelineGapDevApi.checkGapsNow()).not.toEqual([]));
    const state = props.listRef.current!.getState();
    const slots = Array.from({ length: state.endBuffered - state.startBuffered + 1 }, (_, i) => {
      const slot = state.elementAtIndex(state.startBuffered + i)!;
      return { slot, parent: slot.parentNode!, next: slot.nextSibling };
    });
    try {
      for (const { slot } of slots) slot.remove();
      await act(() => vi.advanceTimersByTimeAsync(400));
    } finally {
      for (const { slot, parent, next } of slots.toReversed()) parent.insertBefore(slot, next);
    }
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(blankReports()).toHaveLength(1);
    const [report] = blankReports();
    expect(report!.durationMs).toBeGreaterThanOrEqual(100);
    expect(report!.durationMs).toBeLessThan(2000);
    expect(report!.missingRows).toHaveLength(slots.length);
  });

  it("reports painted rows that overlap while the delayed gap checks are not looking", async () => {
    setup();
    localStorage.removeItem("t3dev:timeline-gap-reports");
    using _timers = fakeTimers();
    const props = baseProps();
    const entries = Array.from({ length: 120 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `overlap-${index}`),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const overlapReports = () =>
      timelineGapDevApi
        .gapReports()
        .filter(
          (report): report is { phase: string; durationMs: number; largestPx: number } =>
            (report as { phase?: string }).phase === "overlap stretch",
        );
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 119:"));
    await vi.waitFor(() => expect(timelineGapDevApi.checkGapsNow()).not.toEqual([]));
    const view = props.listRef.current!.getScrollableNode()!.getBoundingClientRect();
    const row = [...screen.container.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].find(
      (candidate) => {
        const { top } = candidate.getBoundingClientRect();
        return top > view.top + 200 && top < view.bottom - 200;
      },
    )!;
    try {
      row.style.translate = "0 -120px";
      await act(() => vi.advanceTimersByTimeAsync(400));
    } finally {
      row.style.translate = "";
    }
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(overlapReports()).toHaveLength(1);
    const [report] = overlapReports();
    expect(report!.durationMs).toBeGreaterThanOrEqual(100);
    expect(report!.largestPx).toBeGreaterThanOrEqual(110);
  });

  it("reports a scroll through rows that were not drawn, not one over the space under the last row", async () => {
    setup();
    localStorage.removeItem("t3dev:timeline-gap-reports");
    using _timers = fakeTimers();
    const props = baseProps();
    const entries = Array.from({ length: 120 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `travel-${index}`),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} contentInsetEndAdjustment={200} />,
    );
    const travelReports = () =>
      timelineGapDevApi
        .gapReports()
        .filter((report) => (report as { phase?: string }).phase === "scroll travel");
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 119:"));
    await vi.waitFor(() => expect(timelineGapDevApi.checkGapsNow()).not.toEqual([]));
    const viewport = props.listRef.current!.getScrollableNode()!;
    const scrollInSteps = async (step: number) => {
      for (let i = 0; i < 5; i++) {
        viewport.scrollTop += step;
        await act(() => vi.advanceTimersByTimeAsync(50));
      }
      await act(() => vi.advanceTimersByTimeAsync(100));
    };
    await scrollInSteps(-60);
    expect(travelReports()).toEqual([]);
    await scrollInSteps(-4000);
    expect(travelReports()).toHaveLength(1);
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

  it("wraps long history errors inside the chat lane without horizontal timeline overflow", async () => {
    setup();
    const props = baseProps();
    const longCursor =
      "eyJ2IjoxLCJzZXEiOjEwMDAyMDEwLCJzdCI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMSIsInNpIjoidHVybi1pdGVtOnByb3ZpZGVyOmV4YW1wbGU6bmF0aXZlLWl0ZW06cHJvdmlkZXItaW5zdGFuY2UlM0FleGFtcGxlJTNBMTIzNDU2NzgtMTIzNC0xMjM0LTEyMzQtMTIzNDU2Nzg5MDEyJTNBdHVybiUzQTg0JTNBam9iJTNBMTcyIiwicCI6Mn0";
    const error = `Remote environment endpoint http://127.0.0.1:3783/api/orchestration/threads/00000000-0000-4000-8000-000000000001/history?cursor=${longCursor}&deferWork=1&compactIds=1 timed out after 6000ms.`;
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 420, width: 920 }}
        className="[--chat-lane-inset-end:240px]"
      >
        <MessagesTimeline
          {...props}
          timelineEntries={[message("Latest turn")]}
          historyControls={{
            hasMoreHistory: true,
            loading: false,
            error,
            onLoadEarlier: () => {},
          }}
        />
      </div>,
    );

    const status = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(
        '.chat-content-lane > p[role="status"]',
      );
      expect(node).not.toBeNull();
      return node!;
    });
    const lane = status.closest<HTMLElement>(".chat-content-lane")!;
    const viewport = props.listRef.current!.getScrollableNode()!;

    await vi.waitFor(() => {
      expect(getComputedStyle(viewport).overflowX).toBe("hidden");
      expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
      expect(status.scrollWidth).toBeLessThanOrEqual(lane.clientWidth);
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

  it("dismisses the minimap preview card on Escape while keeping focus on the jump button", async () => {
    await using screen = await renderTimeline(
      [0, 1, 2].flatMap((i) => [
        message(`Question ${i}`, {}, `user-${i}`),
        message(`Answer ${i}`, { role: "assistant" }, `assistant-${i}`),
      ]),
    );
    const minimap = screen.getByTestId("timeline-minimap");
    const jumpButton = minimap.getByRole("button", { name: /^Jump to message:/ });
    await expect.element(jumpButton).toBeVisible();

    const escapes: Array<{ target: "pane" | "window"; defaultPrevented: boolean }> = [];
    const listeners = new AbortController();
    using _cleanup = { [Symbol.dispose]: () => listeners.abort() };
    const onEscape = (target: "pane" | "window") => (e: KeyboardEvent) => {
      if (e.key === "Escape") escapes.push({ target, defaultPrevented: e.defaultPrevented });
    };
    const opts = { signal: listeners.signal };
    minimap.element().parentElement!.addEventListener("keydown", onEscape("pane"), opts);
    window.addEventListener("keydown", onEscape("window"), opts);

    await act(() => {
      (jumpButton.element() as HTMLElement).focus();
    });
    await expect.element(jumpButton).toHaveFocus();
    const previewCard = jumpButton.getByText(/^Question \d$/);
    await expect.element(previewCard).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(previewCard).not.toBeInTheDocument();
    await expect.element(jumpButton).toHaveFocus();
    await vi.waitFor(() => expect(escapes).toEqual([]));

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(escapes).toEqual([
        { target: "pane", defaultPrevented: false },
        { target: "window", defaultPrevented: false },
      ]),
    );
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
    const indexed = searchableMessageSegments({ role: "user", text: source, streaming: false });
    const ranges = collectThreadFindRanges(screen.container, query);
    expect(ranges.map(({ rowId, range }) => [rowId, range.toString()])).toEqual([
      [user?.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id"), query],
    ]);
    expect(
      indexed?.reduce((count, segment) => count + countThreadSearchOccurrences(segment, query), 0),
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

  it("stills the busy fork glyph under reduced motion", async () => {
    const fork = Promise.withResolvers<void>();
    const projectedItem = v2Item("assistant_message", {
      id: "assistant-fork",
      messageId: "assistant-fork",
      text: "Forkable answer",
      streaming: false,
    });
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderTimeline(
        [
          {
            ...message("Forkable answer", { role: "assistant" }, "assistant-fork"),
            projectedItem,
          } as Entry,
        ],
        { onForkFromRun: () => fork.promise },
      );
      const button = screen.button("Fork from this response") as HTMLButtonElement;
      await click(button);
      expect(button.disabled).toBe(true);
      expect(getComputedStyle(button.querySelector("svg")!).animationName).toBe("none");
      await act(async () => fork.resolve());
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  const disclosureModes = ["inline", "at-end", "delayed", "grouped-delayed", "grouped-end"];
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
    expect(screen.text()).toMatch(/Retry after .+\./);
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

  it("keeps the citation highlight when Escape closes Find in Thread", async () => {
    const props = baseProps();
    const entries = [
      message("A question", {}, "question"),
      message("the cited answer", { role: "assistant" }, "cited"),
    ];
    const renderWithFind = (findOpen: boolean) => (
      <>
        <div data-side-chat-pane="side">
          <div data-thread-find-bar />
        </div>
        {findOpen ? (
          <div data-thread-find-bar>
            <input type="search" aria-label="Find in thread" />
          </div>
        ) : null}
        <MessagesTimeline
          {...props}
          timelineEntries={entries}
          citationRequest={CITATION_REQUEST}
          citationHistory={{ _tag: "found" }}
        />
      </>
    );
    await using screen = await renderElement(renderWithFind(true));
    const highlighted = () => document.querySelector("[data-citation-highlighted]");
    await vi.waitFor(() => expect(highlighted()).not.toBeNull());

    const findInput = screen
      .getByRole("searchbox", { name: "Find in thread" })
      .element() as HTMLInputElement;
    findInput.focus();
    await userEvent.keyboard("{Escape}");
    expect(highlighted()).not.toBeNull();

    await screen.rerender(renderWithFind(false));
    await userEvent.keyboard("{Escape}");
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
      startedAt: null,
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

  function longCitationThreadEntries(): Entry[] {
    return Array.from({ length: 22 }, (_, index) => {
      const id =
        index === 1 ? "cited-early" : index === 21 ? "cited-late" : `turn-message-${index}`;
      const text =
        index === 1
          ? "the early cited answer near the top"
          : index === 21
            ? "the latest cited answer at the bottom"
            : `Message ${index} with enough text to push the timeline past the viewport height.`;
      return message(text, { role: index % 2 === 0 ? "user" : "assistant" }, id);
    });
  }

  function citationRequestFor(
    messageId: string,
    text: string,
    key: string,
  ): NonNullable<TimelineProps["citationRequest"]> {
    return {
      key,
      citation: {
        version: 1,
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-cited"),
        messageId: MessageId.make(messageId),
        text,
        start: 0,
        end: text.length,
        prefix: "",
        suffix: "",
      },
    };
  }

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

  it("updates Scroll to end where a citation jump lands", async () => {
    const entries = longCitationThreadEntries();
    const routeThreadKey = `environment-local:thread-${Math.random().toString(36).slice(2)}`;
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderElement(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={null}
        />,
      );
      const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
      await vi.waitFor(() => {
        expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 3);
        expect(viewport.scrollTop).toBeGreaterThan(viewport.clientHeight);
      });
      await expect
        .element(screen.getByRole("button", { name: "Scroll to end" }))
        .not.toBeInTheDocument();

      await screen.rerender(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={citationRequestFor(
            "cited-early",
            "the early cited answer near the top",
            "jump-early",
          )}
        />,
      );
      await vi.waitFor(() => {
        expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
          "the early cited answer near the top",
        );
        expect(viewport.scrollTop).toBeLessThan(viewport.clientHeight);
      });
      await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();

      await screen.rerender(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={citationRequestFor(
            "cited-late",
            "the latest cited answer at the bottom",
            "jump-late",
          )}
        />,
      );
      await vi.waitFor(() =>
        expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
          "the latest cited answer at the bottom",
        ),
      );
      await expect
        .element(screen.getByRole("button", { name: "Scroll to end" }))
        .not.toBeInTheDocument();
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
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

  it.each([undefined, "model", "effort", "failed", "queued"] as const)(
    "keeps a %s switch note under the full user bubble",
    async (change) => {
      setup();
      const entry = {
        ...message(AUTOMATION_PROMPT),
        ...(change
          ? {
              projectedItem: v2Item("user_message", {
                status: change === "failed" ? "failed" : "completed",
                inputIntent: change === "queued" ? "queued_turn" : "turn_start",
                modelSwitch: {
                  from: {
                    instanceId: "codex",
                    model: "before",
                    options: [{ id: "reasoningEffort", value: "low" }],
                  },
                  to: {
                    instanceId: "codex",
                    model: change === "effort" ? "before" : "after",
                    options: [{ id: "reasoningEffort", value: "high" }],
                  },
                },
              }),
            }
          : {}),
      };
      await using screen = await renderTimeline([entry]);
      expect(screen.buttons(/^Automation/)).toHaveLength(0);
      expect(screen.text()).toContain("Label every new issue and close duplicates.");
      const note = screen.container.querySelector<HTMLElement>("[data-model-switch-note]");
      if (!change) {
        expect(note).toBeNull();
        return;
      }
      expect(note?.textContent).toBe(
        change === "effort" ? "low → high" : "before low → after high",
      );
      if (change === "failed")
        await expect.element(screen.getByText("failed", { exact: true })).toBeVisible();
      const bubble = screen.container.querySelector<HTMLElement>(".surface-bubble")!;
      const row = bubble.closest<HTMLElement>('[data-timeline-row-kind="message"]')!;
      expect(row.contains(note)).toBe(true);
      expect(bubble.contains(note)).toBe(false);
      expect(note!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        bubble.getBoundingClientRect().bottom,
      );
      const before = row.getBoundingClientRect().height;
      await userEvent.hover(bubble);
      expect(row.getBoundingClientRect().height).toBe(before);
      expect(screen.buttons("Copy message")).toHaveLength(1);
    },
  );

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

  it("leaves messages sent by T3 Code as full bubbles", async () => {
    setup();
    await using screen = await renderTimeline([
      message(AGENT_MESSAGE, { createdBy: "agent", creationSource: "server" }),
    ]);
    expect(screen.buttons(/^Agent/)).toHaveLength(0);
    expect(screen.text()).toContain("drops the index");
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
  });

  it("shows file names instead of raw file links in folded agent headers", async () => {
    setup();
    await using screen = await renderTimeline([
      message("[definition.ts](/abs/path/definition.ts) has the bug\n\nFull details below.", {
        createdBy: "agent",
        senderThreadId: SENDER_THREAD_ID,
      }),
    ]);
    const row = screen.button(/^Agent/);
    expect(row.textContent).toContain("definition.ts has the bug");
    expect(row.textContent).not.toContain("/abs/path/definition.ts");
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
  it("shows an attached image whose file name starts with preview-annotation-", async () => {
    const name = "preview-annotation-1.png";
    const src =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    await using screen = await renderTimeline([
      message("", {
        attachments: [
          {
            type: "image",
            id: "shot",
            name,
            mimeType: "image/png",
            sizeBytes: 70,
            previewUrl: src,
          },
        ],
      }),
    ]);
    await expect.element(screen.getByRole("img", { name })).toBeVisible();
  });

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
    {
      label: "shows a legacy message's screenshot named after the annotation inside the annotation",
      screenshotContextId: undefined,
      name: "preview-annotation-sidebar.png",
      legacy: true,
      inAnnotation: true,
    },
    {
      label: "keeps a preview-annotation- upload beside a screenshotless annotation in the gallery",
      screenshotContextId: undefined,
      name: "preview-annotation-mockup.png",
      legacy: false,
      inAnnotation: false,
    },
    {
      label: "keeps an upload named after a screenshotless annotation in the gallery",
      screenshotContextId: undefined,
      name: "preview-annotation-sidebar.png",
      legacy: false,
      inAnnotation: false,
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

  it("keeps an unavailable viewed image inside the work-log height cap", async () => {
    stubbedAsset.failed = true;
    onTestFinished(() => {
      stubbedAsset.failed = false;
    });
    const read = work("read-step-1", {
      label: "Read step-1.jpg",
      toolTitle: "Read",
      tone: "tool",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      viewedImagePath: "/repo/step-1.jpg",
    });
    await using screen = await renderTimeline([read], { workspaceRoot: "/repo" });
    await click(screen.button(/Read/));
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>('[role="alert"]');
      expect(element).toBeTruthy();
      return element!;
    });
    const size = await vi.waitFor(() => {
      const rect = frame.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      return rect;
    });
    expect(size.height).toBeLessThanOrEqual(257);
    expect(size.width).toBeLessThanOrEqual(456);
    expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.02);
  });

  it("shows no unavailable image while a Read is opening it, then shows the image", async () => {
    // The file does not exist yet, so asking for it would fail.
    stubbedAsset.failed = true;
    onTestFinished(() => {
      stubbedAsset.failed = false;
      stubbedAsset.url = "";
    });
    const base = baseProps();
    const timeline = (pending: boolean) => (
      <MessagesTimeline
        {...base}
        workspaceRoot="/repo"
        timelineEntries={[
          work("read-later", {
            label: "Read later.png",
            toolTitle: "Read",
            tone: "tool",
            itemType: "dynamic_tool",
            toolLifecycleStatus: pending ? "inProgress" : "completed",
            viewedImagePath: "/repo/later.png",
          }),
        ]}
      />
    );
    // A running Read has no expandable row here, so nothing asks for the image until it ends.
    await using screen = await renderElement(timeline(true));
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(screen.text()).not.toContain("Image unavailable");

    stubbedAsset.failed = false;
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    await screen.rerender(timeline(false));
    await click(screen.button(/Read/));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector<HTMLImageElement>('img[alt="later.png"]')?.className,
      ).not.toContain("invisible"),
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

  it("reveals the next unloaded find match after loading skipped turns fails", async () => {
    setup();
    const base = baseProps();
    const firstText = "Needle in the loaded turn";
    const skippedText = "Needle in the skipped turn";
    const first = message(firstText, {}, "loaded");
    const skipped = message(skippedText, {}, "skipped");
    const latest = message("Latest turn", {}, "latest");

    function Timeline() {
      const [error, setError] = useState<string | null>(null);
      const [loaded, setLoaded] = useState(false);
      const [match, setMatch] = useState(first);
      return (
        <>
          <button type="button" onClick={() => setMatch(skipped)}>
            Next match
          </button>
          <MessagesTimeline
            {...base}
            timelineEntries={loaded ? [first, skipped, latest] : [first, latest]}
            liveFollowEnabled={false}
            findOpen
            findExpanded
            findQuery="Needle"
            findNavigationId={match === first ? 1 : 2}
            activeFindMatch={{ entryId: match.id, runId: null, occurrence: 0 }}
            historyControls={{
              hasMoreHistory: false,
              loading: false,
              error,
              gaps: loaded ? [] : [{ seamItemId: "latest", ordinal: 9 }],
              onLoadGap: async () => setError("Could not load skipped turns"),
              onLoadEarlier: (target) => {
                if (target !== skipped.id) return;
                setError(null);
                setLoaded(true);
              },
            }}
          />
        </>
      );
    }

    await using screen = await renderElement(<Timeline />);
    await expect.element(screen.getByText(firstText, { exact: true })).toBeVisible();
    await click(screen.button("Load skipped turns"));
    await expect.element(screen.getByText("Could not load skipped turns")).toBeVisible();
    await click(screen.button("Next match"));

    await vi.waitFor(() =>
      expect(screen.getByText(skippedText, { exact: true }).query()?.textContent ?? null).toBe(
        skippedText,
      ),
    );
  });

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
  // The redesign lists a turn's subagents one row each, with no group to open.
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

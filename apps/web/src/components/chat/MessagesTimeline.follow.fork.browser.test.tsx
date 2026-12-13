import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

// The fork's copy of upstream's "keeps following a streaming turn after a heading is expanded at
// the bottom" (MessagesTimeline.browser.test.tsx), which flaked once in CI 3 px short. Same scenario
// and check; a failure names its scroll numbers, to tell a slow smooth scroll from a follow that
// stops short. Upstream's copy stays as upstream's (fork/AGENTS.md), so data comes only from this one.

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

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
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]>,
  id: string,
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

describe("MessagesTimeline follow at the end (fork diagnostics)", () => {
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
    // Attempts, not times: tests read no clock. Scroll events in the last attempts mean a slow scroll.
    let attempt = 0;
    const scrollEvents: Array<{ readonly attempt: number; readonly top: number }> = [];
    viewport.addEventListener("scroll", () =>
      scrollEvents.push({ attempt, top: viewport.scrollTop }),
    );
    const waitUntilFollowingEnd = async () => {
      attempt = 0;
      scrollEvents.length = 0;
      await vi.waitFor(() => {
        attempt += 1;
        const recent = scrollEvents
          .slice(-5)
          .map((event) => `attempt ${event.attempt} at ${event.top}`)
          .join(", ");
        expect(
          distanceFromEnd(),
          `scrollTop=${viewport.scrollTop} scrollHeight=${viewport.scrollHeight} clientHeight=${viewport.clientHeight} attempts=${attempt} scrollEvents=${scrollEvents.length} last=[${recent}]`,
        ).toBeLessThan(2);
      });
    };
    await waitUntilFollowingEnd();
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
    await waitUntilFollowingEnd();
  });
});

// While a turn works the timeline follows the end smoothly, but a jump of more than a viewport (a long reply landing at
// once) goes at once: a smooth scroll that far outlasts upstream's 1 s wait on CI's GPU-less Linux.
describe("MessagesTimeline follow while working (fork)", () => {
  const setUp = async (runId: RunId) => {
    const ready = Promise.withResolvers<void>();
    const props = { ...baseProps(), isWorking: true, onListReady: () => ready.resolve() };
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const entries = [
      ...Array.from({ length: 30 }, (_, index) =>
        message(`Earlier context ${index}`, {}, `context-${index}`),
      ),
      message("Started", { role: "assistant", runId }, "started"),
    ];
    // Disposed if setting up fails; the caller owns it from the return on.
    await using stack = new AsyncDisposableStack();
    const screen = stack.use(
      await render(<MessagesTimeline {...props} timelineEntries={entries} />, { container }),
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    // The list's first scroll done, and an end scroll of the test's own finished: a scroll the list started while
    // mounting and never confirmed would otherwise take the measured step over at once.
    await ready.promise;
    await props.listRef.current!.scrollToEnd({ animated: false });
    const scrolls = vi.spyOn(viewport, "scrollTo");
    const add = (text: string) =>
      screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[...entries, message(text, { role: "assistant", runId }, "streamed")]}
        />,
      );
    const owned = stack.move();
    return {
      viewport,
      distance,
      scrolls,
      add,
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    };
  };
  const behaviors = (scrolls: {
    readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> };
  }) => scrolls.mock.calls.map(([options]) => (options as ScrollToOptions | undefined)?.behavior);

  it("follows the end at once, not smoothly, when it jumps more than a viewport", async () => {
    await using setup = await setUp(RunId.make("jump-run"));
    const { viewport, distance, scrolls, add } = setup;
    const before = viewport.scrollHeight;
    await add("Streamed reply\n\n".repeat(40));
    const grew = viewport.scrollHeight - before;
    expect(grew, "the reply moved the end more than a viewport").toBeGreaterThan(
      viewport.clientHeight,
    );
    await vi.waitFor(() => expect(distance()).toBeLessThan(2));
    expect(behaviors(scrolls)).toContain("instant");
  });

  it("keeps the smooth follow for a small streaming step", async () => {
    await using setup = await setUp(RunId.make("step-run"));
    const { distance, scrolls, add } = setup;
    await add("One more line of the reply");
    await vi.waitFor(() => expect(distance()).toBeLessThan(2));
    expect(behaviors(scrolls)).toContain("smooth");
    expect(behaviors(scrolls)).not.toContain("instant");
  });
});

// A streamed step that lands while the list's first scroll is still going can end that scroll with the end-follow lost:
// the timeline follows again once the list is ready. The list's own reset to the top happens hidden, never shown.
describe("MessagesTimeline's first scroll (fork)", () => {
  it("ends at the end after a step during the first scroll, never showing the top", async () => {
    const runId = RunId.make("first-scroll-run");
    const props = { ...baseProps(), isWorking: true };
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const entries = [
      ...Array.from({ length: 30 }, (_, index) =>
        message(`Earlier context ${index}`, {}, `context-${index}`),
      ),
      message("Started", { role: "assistant", runId }, "started"),
    ];
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    const shownAtTop: string[] = [];
    viewport.addEventListener("scroll", () => {
      if (viewport.scrollTop !== 0) return;
      const shown = [...viewport.querySelectorAll("p")].filter(
        (node) =>
          node.textContent?.startsWith("Earlier context") &&
          node.checkVisibility({ opacityProperty: true }),
      );
      if (shown.length > 0) shownAtTop.push(shown[0]!.textContent ?? "");
    });
    await vi.waitFor(() => expect(distance()).toBeLessThan(2));
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...entries,
          message("One more line of the reply", { role: "assistant", runId }, "streamed"),
        ]}
      />,
    );
    await vi.waitFor(() => expect(distance()).toBeLessThan(2));
    expect(shownAtTop, "the top shown while the list started").toEqual([]);
  });
});

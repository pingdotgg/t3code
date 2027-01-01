import { Profiler, type ProfilerOnRenderCallback } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import {
  countDomNodes,
  countTooltipPortals,
  FRAME_BUDGET_120FPS_MS,
  FRAME_BUDGET_60FPS_MS,
  measureFrameWorkBudget,
  measureHostVsyncMs,
  percentile,
} from "./perfBudget";

const ROW_COUNT = 120;
const THREAD_KEYS = Array.from({ length: ROW_COUNT }, (_, index) => `env-local:thread-${index}`);

function IsolatedThreadRow({
  threadKey,
  onCommit,
}: {
  readonly threadKey: string;
  readonly onCommit: (threadKey: string) => void;
}) {
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const lastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);

  const handleRender: ProfilerOnRenderCallback = (_id, phase) => {
    if (phase === "update") {
      onCommit(threadKey);
    }
  };

  return (
    <Profiler id={threadKey} onRender={handleRender}>
      <SharedTooltipTrigger
        label={`Tooltip for ${threadKey}`}
        render={
          <button
            type="button"
            data-testid={`perf-row-${threadKey}`}
            data-selected={isSelected ? "true" : "false"}
            data-visited={lastVisitedAt ?? ""}
            className="flex h-7 w-full items-center justify-between px-2 text-xs transition-colors"
          />
        }
      >
        <span>{threadKey}</span>
        <span>{isSelected ? "selected" : "idle"}</span>
      </SharedTooltipTrigger>
    </Profiler>
  );
}

function PerfThreadList({ onCommit }: { readonly onCommit: (threadKey: string) => void }) {
  return (
    <SharedTooltipProvider>
      <div data-testid="perf-thread-list" className="flex w-72 flex-col">
        {THREAD_KEYS.map((threadKey) => (
          <IsolatedThreadRow key={threadKey} threadKey={threadKey} onCommit={onCommit} />
        ))}
      </div>
    </SharedTooltipProvider>
  );
}

function scopedPerfStores(): Disposable {
  useThreadSelectionStore.getState().clearSelection();
  useUiStateStore.setState({ threadLastVisitedAtById: {} });
  return {
    [Symbol.dispose]() {
      useThreadSelectionStore.getState().clearSelection();
      useUiStateStore.setState({ threadLastVisitedAtById: {} });
    },
  };
}

describe("web render & 120 FPS performance budgets", () => {
  it("keeps per-frame compositor drag work within the 120 FPS budget (<= 8.33ms p95) and paced to host vsync", async () => {
    using _stores = scopedPerfStores();
    const commitCounts = new Map<string, number>();
    await using screen = await render(
      <PerfThreadList
        onCommit={(key) => {
          commitCounts.set(key, (commitCounts.get(key) ?? 0) + 1);
        }}
      />,
      { router: false },
    );

    const draggedRow = screen.container.querySelector(
      `[data-testid="perf-row-${THREAD_KEYS[10]}"]`,
    ) as HTMLElement | null;
    expect(draggedRow).not.toBeNull();

    commitCounts.clear();

    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5], 0.95)).toBe(5);
    const hostVsyncMs = await measureHostVsyncMs();
    expect(hostVsyncMs).toBeGreaterThan(0);

    const summary = await measureFrameWorkBudget({
      hostVsyncMs,
      frames: 30,
      step: (frameIndex) => {
        if (!draggedRow) return;
        draggedRow.style.transform = `translate3d(0, ${frameIndex * 2}px, 0)`;
      },
    });

    // Hardware-independent 120 FPS main-thread JS work budget.
    expect(summary.workMs.p95).toBeLessThanOrEqual(FRAME_BUDGET_120FPS_MS);
    // rAF pacing stays aligned to host vsync (60 Hz software or 120 Hz GPU).
    expect(summary.rafDeltaMs.p50).toBeLessThanOrEqual(
      Math.max(summary.hostVsyncMs * 1.35, FRAME_BUDGET_60FPS_MS * 1.25),
    );
    expect(summary.droppedFrames).toBeLessThanOrEqual(1);
    expect(commitCounts.size).toBe(0);
  });

  it("keeps tooltip portals bounded (<= 1) and DOM nodes lean across 120 rows", async () => {
    using _stores = scopedPerfStores();
    await using screen = await render(<PerfThreadList onCommit={() => undefined} />, {
      router: false,
    });

    expect(countTooltipPortals()).toBeLessThanOrEqual(1);
    expect(countDomNodes(screen.container)).toBeLessThanOrEqual(ROW_COUNT * 6);

    const firstRow = screen.getByTestId(`perf-row-${THREAD_KEYS[0]}`);
    const tenthRow = screen.getByTestId(`perf-row-${THREAD_KEYS[10]}`);
    await userEvent.hover(firstRow);
    expect(countTooltipPortals()).toBeLessThanOrEqual(1);
    await userEvent.hover(tenthRow);
    expect(countTooltipPortals()).toBeLessThanOrEqual(1);
  });

  it("isolates single-thread store updates to zero unrelated row re-renders within 120 FPS work budget", async () => {
    using _stores = scopedPerfStores();
    const commitCounts = new Map<string, number>();
    await using screen = await render(
      <PerfThreadList
        onCommit={(key) => {
          commitCounts.set(key, (commitCounts.get(key) ?? 0) + 1);
        }}
      />,
      { router: false },
    );

    const targetSelectKey = THREAD_KEYS[42]!;
    const targetVisitKey = THREAD_KEYS[7]!;

    commitCounts.clear();

    await act(() => {
      useThreadSelectionStore.getState().toggleThread(targetSelectKey);
    });

    expect(
      screen.container
        .querySelector(`[data-testid="perf-row-${targetSelectKey}"]`)
        ?.getAttribute("data-selected"),
    ).toBe("true");

    const unrelatedAfterSelect = [...commitCounts.entries()].filter(
      ([key]) => key !== targetSelectKey,
    );
    expect(unrelatedAfterSelect).toEqual([]);
    expect(commitCounts.get(targetSelectKey)).toBe(1);

    commitCounts.clear();

    await act(() => {
      useUiStateStore.setState((state) => ({
        threadLastVisitedAtById: {
          ...state.threadLastVisitedAtById,
          [targetVisitKey]: "2027-01-01T10:00:00.000Z",
        },
      }));
    });

    const unrelatedAfterVisit = [...commitCounts.entries()].filter(
      ([key]) => key !== targetVisitKey,
    );
    expect(unrelatedAfterVisit).toEqual([]);
    expect(commitCounts.get(targetVisitKey)).toBe(1);

    // Rapid per-frame single-thread selection toggles still fit inside 120 FPS work budget.
    commitCounts.clear();
    const toggleSummary = await measureFrameWorkBudget({
      frames: 15,
      step: (frameIndex) => {
        const key = THREAD_KEYS[frameIndex % 3]!;
        useThreadSelectionStore.getState().toggleThread(key);
      },
    });
    expect(toggleSummary.workMs.p95).toBeLessThanOrEqual(FRAME_BUDGET_120FPS_MS);
  });
});

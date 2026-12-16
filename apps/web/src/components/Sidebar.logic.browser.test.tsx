import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import {
  SidebarVirtualizedContext,
  useSidebarRowSubscriptionLease,
  useSnoozeWakeClock,
  type SidebarVirtualLeaseMode,
} from "./Sidebar.logic";
import {
  SIDEBAR_LIST_GAP_PX,
  useSidebarVirtualizer,
  type SidebarVirtualItemDescriptor,
} from "./sidebar/sidebarVirtualizer";

const MOUNTED_AT_MS = Date.parse("2026-10-24T08:00:00.000Z");

function WakeClock(props: { readonly threads: ReadonlyArray<{ readonly snoozedUntil: string }> }) {
  return <output>{useSnoozeWakeClock(props.threads)}</output>;
}

function LeaseProbe(props: { readonly mode: SidebarVirtualLeaseMode; readonly isActive: boolean }) {
  return (
    <SidebarVirtualizedContext value={props.mode}>
      <LeaseReader isActive={props.isActive} />
    </SidebarVirtualizedContext>
  );
}

function LeaseReader(props: { readonly isActive: boolean }) {
  const { leaseLiveStatus } = useSidebarRowSubscriptionLease(props.isActive);
  return <output>{String(leaseLiveStatus)}</output>;
}

describe("useSnoozeWakeClock", () => {
  it("settles in one step when many distinct wakes passed during a sleep", async () => {
    using now = vi.spyOn(Date, "now").mockReturnValue(MOUNTED_AT_MS);
    // More distinct wakes than React's 25 render-phase re-render limit.
    const threads = Array.from({ length: 40 }, (_, index) => ({
      snoozedUntil: new Date(MOUNTED_AT_MS + 1 + index * 60_000).toISOString(),
    }));
    await using screen = await render(<WakeClock threads={threads} />, {
      // A bare hook host; nothing here links or navigates.
      router: false,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent(String(MOUNTED_AT_MS));

    // The machine resumes after every wake has passed; the first wake's timer fires late.
    const resumedAtMs = MOUNTED_AT_MS + 24 * 60 * 60_000;
    now.mockReturnValue(resumedAtMs);

    // The clock lands on the last elapsed wake, so every woken thread has left the shelf.
    const lastWakeMs = MOUNTED_AT_MS + 1 + 39 * 60_000;
    await expect.element(screen.getByRole("status")).toHaveTextContent(String(lastWakeMs));
  });
});

describe("useSidebarRowSubscriptionLease", () => {
  it("pauses inactive virtual leases while the sidebar is hidden and enables them when visible", async () => {
    await using screen = await render(<LeaseProbe mode="hidden" isActive={false} />, {
      // A bare hook host; nothing here links or navigates.
      router: false,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent("false");

    await screen.rerender(<LeaseProbe mode="hidden" isActive={true} />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("true");

    await screen.rerender(<LeaseProbe mode="visible" isActive={false} />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("true");
  });
});

const EMPTY_PINNED: readonly number[] = [];

function VirtualizerHarness(props: {
  readonly items: readonly SidebarVirtualItemDescriptor[];
  readonly rowHeight: (index: number) => number;
  readonly width: number;
  readonly withDraft?: boolean;
  readonly onWindowCommit?: () => void;
}) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const { segments } = useSidebarVirtualizer({
    items: props.items,
    listRef,
    pinnedIndices: EMPTY_PINNED,
    enabled: true,
    onWindowCommit: props.onWindowCommit,
  });
  return (
    <div
      data-slot="scroll-area-viewport"
      style={{ width: props.width, height: 300, overflowY: "auto", overflowAnchor: "none" }}
    >
      <ul
        ref={listRef}
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          gap: SIDEBAR_LIST_GAP_PX,
          margin: 0,
          padding: 0,
          listStyle: "none",
        }}
      >
        {props.withDraft ? (
          <>
            <li>
              <div data-testid="sidebar-draft-row" style={{ height: 50 }} />
            </li>
            <li aria-hidden data-testid="sidebar-draft-divider" style={{ height: 1 }} />
          </>
        ) : null}
        {(segments ?? []).map((segment) =>
          segment.kind === "spacer" ? (
            <li
              key={segment.key}
              data-virtual-spacer=""
              style={{ height: segment.height, flexShrink: 0 }}
            />
          ) : (
            <li
              key={props.items[segment.index]!.key}
              data-row-index={segment.index}
              style={{ height: props.rowHeight(segment.index), flexShrink: 0 }}
            />
          ),
        )}
      </ul>
    </div>
  );
}

describe("useSidebarVirtualizer", () => {
  it("excludes the draft divider, anchors a jump into an unmeasured group, and re-measures on width resize", async () => {
    const items: SidebarVirtualItemDescriptor[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        key: `card-${i}`,
        estimatedStride: 65,
        strideGroup: "card",
      })),
      ...Array.from({ length: 120 }, (_, i) => ({
        key: `slim-${i}`,
        estimatedStride: 37,
        strideGroup: "slim",
      })),
    ];
    let card0Height = 64;
    const rowHeight = (index: number) => (index === 0 ? card0Height : index < 20 ? 64 : 50);

    let commitCount = 0;
    const onWindowCommit = () => {
      commitCount += 1;
    };
    await using screen = await render(
      <VirtualizerHarness
        items={items}
        rowHeight={rowHeight}
        width={320}
        withDraft
        onWindowCommit={onWindowCommit}
      />,
      {
        // Bare virtualizer harness; nothing here links or navigates.
        router: false,
      },
    );
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    const list = screen.container.querySelector<HTMLUListElement>("ul")!;

    // Draft divider is excluded so stride measurement runs and card height (64 + 1) stays exact.
    await vi.waitFor(() => {
      expect(list.querySelector('[data-row-index="0"]')).not.toBeNull();
    });

    // Jump into the unmeasured slim shelf (estimated 37px, actual 50px).
    // Before learning "slim" = 51, index 80 is at 50+1+1 + 20*65 + 60*37 ~= 3572.
    viewport.scrollTop = 3600;
    viewport.dispatchEvent(new Event("scroll"));

    await vi.waitFor(() => {
      expect(list.querySelector('[data-row-index="80"]')).not.toBeNull();
    });
    const viewportRect = viewport.getBoundingClientRect();
    const visibleAfterJump = Array.from(
      list.querySelectorAll<HTMLElement>("[data-row-index]"),
    ).find((el) => {
      const rect = el.getBoundingClientRect();
      return rect.bottom > viewportRect.top && rect.top < viewportRect.bottom;
    });
    // Visible rows stay in the viewport after the leading spacer grows by ~60 * 14 = 840px.
    expect(visibleAfterJump).not.toBeNull();
    expect(viewport.scrollTop).toBeGreaterThan(4100);
    const totalHeightAtWide = list.scrollHeight;

    // Scroll back to top and narrow the viewport so card 0 wraps taller (+26px); ResizeObserver re-measures.
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(list.querySelector('[data-row-index="0"]')).not.toBeNull();
    });
    const commitsBeforeResize = commitCount;
    card0Height = 90;
    await screen.rerender(
      <VirtualizerHarness
        items={items}
        rowHeight={rowHeight}
        width={220}
        withDraft
        onWindowCommit={onWindowCommit}
      />,
    );
    // Wait for ResizeObserver to re-measure and commit card 0's new 91px stride.
    await vi.waitFor(() => {
      expect(commitCount).toBeGreaterThan(commitsBeforeResize);
    });
    viewport.scrollTop = 2500;
    viewport.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(list.querySelector('[data-row-index="0"]')).toBeNull();
      expect(list.scrollHeight).toBe(totalHeightAtWide + 26);
    });
  });
});

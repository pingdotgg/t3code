import { StrictMode, createRef, type ReactNode } from "react";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_CARD_GAP } from "./threadDetailsCardLayout";
import { THREAD_DETAILS_BLOCKS, type ThreadDetailsBlockId } from "./threadDetailsItems";
import "../../index.css";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = {
  x: 928 - THREAD_DETAILS_CARD_GAP,
  y: 0,
  right: THREAD_DETAILS_CARD_GAP,
  width: 272,
  height: 400,
} as const;

function setup() {
  localStorage.clear();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      localStorage.clear();
      anchor.remove();
    },
  };
}

function Card({
  threadRef,
  inline,
  fixture,
  height = placement.height,
  measureDetailsCard = () => {},
  children,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  height?: number;
  measureDetailsCard?: (measurement: { fullContentHeight: number }) => void;
  children?: ReactNode;
}) {
  const at = { ...placement, height };
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard,
          detailsCardTopInset: 0,
          preferredDetailsCard: at,
          detailsCardPlacement: inline ? at : null,
        }}
      >
        <ThreadDetailsCard threadRef={threadRef} anchor={fixture.anchor} handle={fixture.handle}>
          {children ?? <p style={{ height: 100 }}>Details for {threadRef.threadId}</p>}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("scrolls tall inline content inside its bounds without dropping sections or changing reported height", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  const measureDetailsCard = vi.fn<(measurement: { fullContentHeight: number }) => void>();
  const content = (
    <div className="thread-details-stack flex flex-col gap-1.5">
      <ThreadDetailsSection title="Automations">
        <div style={{ height: 180 }}>Automation row</div>
      </ThreadDetailsSection>
      <ThreadDetailsSection title="Lineage">
        <div style={{ height: 180 }}>Lineage row</div>
      </ThreadDetailsSection>
      <ThreadDetailsSection title="Side chats">
        <div style={{ height: 180 }}>Side chat row</div>
      </ThreadDetailsSection>
    </div>
  );
  await using screen = await render(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      height={300}
      measureDetailsCard={measureDetailsCard}
    >
      {content}
    </Card>,
  );

  // Every section stays present and expanded; there is no "Show all details" cut.
  await expect
    .element(page.getByRole("button", { name: "Show all details" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Automation row")).toBeInTheDocument();
  await expect.element(page.getByText("Lineage row")).toBeInTheDocument();
  await expect.element(page.getByText("Side chat row")).toBeInTheDocument();

  const card = page.getByRole("region", { name: "Thread details" });
  const viewport = card.element().querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await vi.waitFor(() => {
    expect(viewport.clientHeight).toBeLessThanOrEqual(300);
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  });
  await vi.waitFor(() => expect(measureDetailsCard).toHaveBeenCalled());
  const fullHeight = measureDetailsCard.mock.calls.at(-1)![0].fullContentHeight;
  expect(fullHeight).toBeGreaterThan(540);

  // Tightening the viewport height scrolls inside the smaller box without changing measured height or folding sections.
  await screen.rerender(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      height={220}
      measureDetailsCard={measureDetailsCard}
    >
      {content}
    </Card>,
  );
  await vi.waitFor(() => expect(viewport.clientHeight).toBeLessThanOrEqual(220));
  expect(
    page.getByRole("button", { name: "Automations" }).element().getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    page.getByRole("button", { name: "Lineage" }).element().getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    page.getByRole("button", { name: "Side chats" }).element().getAttribute("aria-expanded"),
  ).toBe("true");
  expect(new Set(measureDetailsCard.mock.calls.map(([call]) => call.fullContentHeight))).toEqual(
    new Set([fullHeight]),
  );

  // Short content keeps the inline frame sized to its content rather than stretching to the full viewport height.
  await screen.rerender(
    <Card threadRef={threadB} inline fixture={fixture} height={400}>
      <div style={{ height: 140 }}>Short details</div>
    </Card>,
  );
  await vi.waitFor(() => {
    expect(viewport.clientHeight).toBeLessThan(200);
    expect(viewport.scrollHeight).toBe(viewport.clientHeight);
  });
});

it("collapses and expands each section independently without affecting siblings or merging cards", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  const measureDetailsCard = vi.fn<(measurement: { fullContentHeight: number }) => void>();
  const emptyBlocks = Object.fromEntries(
    THREAD_DETAILS_BLOCKS.map((block) => [block.id, null]),
  ) as Record<ThreadDetailsBlockId, ReactNode>;
  const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
    ...emptyBlocks,
    automations: (
      <ThreadDetailsSection title="Automations" summary={2}>
        <div style={{ height: 120 }}>Automation item</div>
      </ThreadDetailsSection>
    ),
    relationships: (
      <>
        <ThreadDetailsSection title="Lineage" collapsedSummary={3}>
          <div style={{ height: 120 }}>Lineage item</div>
        </ThreadDetailsSection>
        <ThreadDetailsSection title="Side chats" collapsedSummary={2}>
          <div style={{ height: 120 }}>Side chat item</div>
        </ThreadDetailsSection>
      </>
    ),
  };
  await using _screen = await render(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      height={260}
      measureDetailsCard={measureDetailsCard}
    >
      <div className="thread-details-stack flex flex-col gap-1.5">
        <ThreadDetailsBlocks
          order={THREAD_DETAILS_BLOCKS.map((block) => block.id)}
          blocks={blocks}
        />
      </div>
    </Card>,
  );

  const automationsHeader = page.getByRole("button", { name: /^Automations/ });
  const lineageHeader = page.getByRole("button", { name: /^Lineage/ });
  const sideChatsHeader = page.getByRole("button", { name: /^Side chats/ });
  await expect.element(automationsHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(lineageHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(sideChatsHeader).toHaveAttribute("aria-expanded", "true");

  // Sibling cards inside the relationships block keep a real visual gap and never merge.
  const lineageSection = page.getByRole("region", { name: "Lineage" }).element();
  const sideChatsSection = page.getByRole("region", { name: "Side chats" }).element();
  expect(sideChatsSection.getBoundingClientRect().top).toBeGreaterThan(
    lineageSection.getBoundingClientRect().bottom,
  );

  await vi.waitFor(() => expect(measureDetailsCard).toHaveBeenCalled());
  const initialHeight = measureDetailsCard.mock.calls.at(-1)![0].fullContentHeight;

  // Collapsing Lineage hides only Lineage, shows its collapsed summary, and leaves siblings open.
  await lineageHeader.click();
  await expect.element(lineageHeader).toHaveAttribute("aria-expanded", "false");
  await expect.element(lineageHeader).toHaveTextContent("Lineage3");
  await expect.element(page.getByText("Lineage item")).not.toBeVisible();
  await expect.element(automationsHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(sideChatsHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Automation item")).toBeVisible();
  await expect.element(page.getByText("Side chat item")).toBeInTheDocument();
  await vi.waitFor(() =>
    expect(measureDetailsCard.mock.calls.at(-1)![0].fullContentHeight).toBeLessThan(initialHeight),
  );

  // Expanding Lineage again cleanly restores the exact initial state without mutating siblings.
  await lineageHeader.click();
  await expect.element(lineageHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Lineage item")).toBeVisible();
  await expect.element(automationsHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(sideChatsHeader).toHaveAttribute("aria-expanded", "true");
  await vi.waitFor(() =>
    expect(measureDetailsCard.mock.calls.at(-1)![0].fullContentHeight).toBe(initialHeight),
  );
});

it("switches cleanly between popover and inline modes without reopening the popover", async () => {
  using fixture = setup();
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", true);
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true);
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(document.querySelector('[data-thread-details-panel="popover"]')).not.toBeNull();

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(document.querySelector('[data-thread-details-panel="inline"]')).not.toBeNull();

  // Narrowing back to popover mode keeps the popover closed until the user asks for it.
  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
});

it("focuses the requested branch row when opening the details popover", async () => {
  using fixture = setup();
  const branch = createRef<HTMLButtonElement>();
  await using _screen = await render(
    <ThreadDetailsCard
      threadRef={threadB}
      anchor={fixture.anchor}
      handle={fixture.handle}
      onFocusRequest={() => {
        branch.current?.focus();
        return true;
      }}
    >
      <ThreadDetailsControl ref={branch}>feature/current</ThreadDetailsControl>
    </ThreadDetailsCard>,
  );
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByRole("button", { name: "feature/current" })).toHaveFocus();
});

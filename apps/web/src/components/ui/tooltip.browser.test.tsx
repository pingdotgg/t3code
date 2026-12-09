import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, act, fakeTimers } from "../../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "./tooltip";

function TimelineAction({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Timeline action
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>Timeline action</TooltipTrigger>
      <TooltipPopup>Description</TooltipPopup>
    </Tooltip>
  );
}

it("allows pointer selection in a path tooltip opened by a direct trigger", async () => {
  const path = "/tmp/reports/quarterly-summary.png";
  await using screen = await render(
    <div className="p-20">
      <Tooltip>
        <TooltipTrigger>Quarterly summary</TooltipTrigger>
        <TooltipPopup variant="path">{path}</TooltipPopup>
      </Tooltip>
    </div>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Quarterly summary" }));
  const filename = page.getByText("quarterly-summary.png", { exact: true });
  await expect.element(filename).toBeVisible();
  const popup = filename.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  await userEvent.tripleClick(popup);
  expect(window.getSelection()?.toString()).toBe(path);
  await expect.element(filename).toBeVisible();

  await commands.resetPointer();
  await expect.element(filename).not.toBeInTheDocument();
});

it.each([
  { shared: false, focus: "mouse", keptOpen: false },
  { shared: false, focus: "keyboard", keptOpen: true },
  { shared: true, focus: "mouse", keptOpen: false },
  { shared: true, focus: "keyboard", keptOpen: true },
])(
  "scrolling with a $focus-focused hovered trigger (shared: $shared) keeps it open: $keptOpen",
  async (c) => {
    const onScroll = vi.fn();
    await using screen = await render(
      <TooltipScrollDismissArea
        data-testid="timeline"
        onScrollCapture={onScroll}
        className="h-32 overflow-y-auto"
      >
        <TimelineAction shared={c.shared} />
        <div className="h-96" />
      </TooltipScrollDismissArea>,
    );
    const trigger = screen.getByRole("button", { name: "Timeline action" });
    if (c.focus === "mouse") {
      // A press closes the tooltip; hovering again reopens it with mouse focus kept.
      await userEvent.click(trigger);
      await userEvent.unhover(trigger);
    } else {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveFocus();
    await expect.element(page.getByText("Description")).toBeVisible();

    // One pixel keeps the pointer over the trigger, so only the scroll can close it.
    screen.getByTestId("timeline").element().scrollTop = 1;
    await vi.waitFor(() => expect(onScroll).toHaveBeenCalledOnce());

    if (c.keptOpen) await expect.element(page.getByText("Description")).toBeVisible();
    else await expect.element(page.getByText("Description")).not.toBeInTheDocument();
  },
);

it("blocks sidebar hover cards until scrolling settles", async () => {
  const onOpenChange = vi.fn();
  await using screen = await render(
    <TooltipScrollDismissArea suppressHoverWhileScrolling>
      <div data-testid="viewport">
        <TooltipProvider delay={50} closeDelay={0} timeout={400}>
          <Tooltip>
            <TooltipTrigger>First row</TooltipTrigger>
            <TooltipPopup>First details</TooltipPopup>
          </Tooltip>
          <Tooltip onOpenChange={onOpenChange}>
            <TooltipTrigger>Second row</TooltipTrigger>
            <TooltipPopup>Second details</TooltipPopup>
          </Tooltip>
        </TooltipProvider>
      </div>
    </TooltipScrollDismissArea>,
  );
  using _timers = fakeTimers();
  await act(() => screen.getByTestId("viewport").element().dispatchEvent(new Event("scroll")));
  // A Playwright hover runs the fake clock on for as long as it really takes, so on a slow
  // runner the window lapsed mid-hover; the pointer arrives in the page instead.
  const secondRow = screen.getByRole("button", { name: "Second row" }).element();
  await act(() => {
    secondRow.dispatchEvent(new MouseEvent("mouseenter"));
    secondRow.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(50));
  await expect.element(page.getByText("Second details")).not.toBeInTheDocument();
  expect(onOpenChange.mock.calls.some(([open, details]) => open && !details.isCanceled)).toBe(
    false,
  );

  await act(() => vi.advanceTimersByTime(200));
  await screen.getByRole("button", { name: "First row" }).hover();
  await screen.getByRole("button", { name: "Second row" }).hover();
  await act(() => vi.advanceTimersByTime(600));
  await expect.element(page.getByText("Second details")).toBeInTheDocument();
});

it("closes a nested tooltip when exiting both nested and enclosing triggers directly", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="flex flex-col gap-8 p-4">
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          render={<div className="flex w-60 items-center justify-between p-2" />}
        >
          <span>Thread title</span>
          <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
            Settle
          </SharedTooltipTrigger>
        </SharedTooltipTrigger>
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Outside" }));
  await expect.element(page.getByText("Settle thread")).not.toBeInTheDocument();
});

it("keeps a held side popup in place when its trigger moves as the pointer enters the popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group flex w-80 justify-end p-2">
        {/* Like a sidebar row whose hover actions push its badge aside, then hide when the row loses hover. */}
        <SharedTooltipTrigger
          label="Linked pull request"
          side="right"
          align="start"
          sideOffset={0}
          holdPositionOnExit
          render={<button type="button" className="group-hover:mr-24" />}
        >
          Badge
        </SharedTooltipTrigger>
      </div>
    </SharedTooltipProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Badge" });
  await userEvent.hover(trigger);
  const label = page.getByText("Linked pull request");
  await expect.element(label).toBeVisible();
  const popup = label.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const triggerLeft = trigger.element().getBoundingClientRect().left;
  await vi.waitFor(() =>
    expect(popup.getBoundingClientRect().left).toBeCloseTo(
      trigger.element().getBoundingClientRect().right,
      0,
    ),
  );
  const popupLeft = popup.getBoundingClientRect().left;

  await userEvent.hover(popup);
  await vi.waitFor(() =>
    expect(trigger.element().getBoundingClientRect().left).toBeGreaterThan(triggerLeft),
  );
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
  expect(popup.getBoundingClientRect().left).toBeCloseTo(popupLeft, 0);
});

it("shows a disabled-reason tooltip on a disabled trigger that opts in", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Unavailable on another environment"
        disabled={false}
        render={<div role="option" aria-disabled="true" {...({ disabled: true } as object)} />}
      >
        Disabled item
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
  await expect.element(page.getByText("Unavailable on another environment")).toBeVisible();
});

import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "./tooltip";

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

it.each([{ shared: true }, { shared: false }])(
  "allows disabled={false} to keep a tooltip active on a disabled trigger (shared: $shared)",
  async ({ shared }) => {
    const trigger = (
      <SharedTooltipTrigger
        label="Unavailable on another environment"
        disabled={false}
        render={
          <div
            role="option"
            aria-disabled="true"
            data-disabled=""
            {...({ disabled: true } as object)}
          />
        }
      >
        Disabled item
      </SharedTooltipTrigger>
    );
    await using screen = await render(
      shared ? <SharedTooltipProvider>{trigger}</SharedTooltipProvider> : trigger,
    );

    await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
    await expect.element(page.getByText("Unavailable on another environment")).toBeVisible();
  },
);

it("keeps a tooltip inactive on a disabled trigger when disabled is omitted", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Hidden when disabled"
        render={
          <div
            role="option"
            aria-disabled="true"
            data-disabled=""
            {...({ disabled: true } as object)}
          />
        }
      >
        Disabled item
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
  await expect.element(page.getByText("Hidden when disabled")).not.toBeInTheDocument();
});

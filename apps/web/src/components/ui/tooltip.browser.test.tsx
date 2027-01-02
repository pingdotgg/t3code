import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { WorkflowOpeningBlock } from "../chat/WorkflowOpeningBlock";
import { DeviceControlsRail } from "../device/DeviceControlsRail";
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

it("opens the next menu item's tooltip when the menu moves focus to it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <button type="button">Open menu</button>
      <div role="menu" className="flex flex-col items-start p-4">
        {[
          { item: "Rename", width: "w-32" },
          { item: "Archive", width: "w-48" },
        ].map(({ item, width }) => (
          // A menu focuses the item under the pointer as it moves, blurring the one it left.
          <SharedTooltipTrigger
            key={item}
            label={`${item} hint`}
            side="right"
            sideOffset={40}
            className="h-24"
            render={
              <button
                type="button"
                role="menuitem"
                className={`h-6 ${width}`}
                onPointerMove={(event) => event.currentTarget.focus()}
              />
            }
          >
            {item}
          </SharedTooltipTrigger>
        ))}
      </div>
    </SharedTooltipProvider>,
  );

  // Opened by a click, so focus that follows the pointer is not keyboard focus.
  await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
  await userEvent.hover(screen.getByRole("menuitem", { name: "Rename" }));
  await expect.element(page.getByText("Rename hint")).toBeVisible();
  // Archive's wider end lies on the way to Rename's popup, so Archive waits behind the safe polygon.
  const archive = screen.getByRole("menuitem", { name: "Archive" });
  await userEvent.hover(archive, { position: { x: 150, y: 2 } });
  await expect.element(page.getByText("Archive hint")).toBeVisible();
});

it("keeps a held side popup in place when its trigger moves as the pointer enters the popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group flex w-64 justify-end p-2">
        {/* Like a sidebar row whose hover actions push its badge aside, then hide when the row loses hover.
            The badge moves less than half its width, so the pointer stays on it and off the popup. */}
        <SharedTooltipTrigger
          label="Linked pull request"
          side="right"
          align="start"
          sideOffset={0}
          holdPositionOnExit
          render={<button type="button" className="w-24 group-hover:mr-8" />}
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

it("does not swallow the wheel when the pointer rests on a tooltip over a scrolling list", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div data-testid="list" className="h-48 w-64 overflow-y-auto">
        <div className="h-24" />
        <SharedTooltipTrigger label="Snooze thread" render={<button type="button" />}>
          Snooze
        </SharedTooltipTrigger>
        <div className="h-96" />
      </div>
    </SharedTooltipProvider>,
  );
  const list = screen.getByTestId("list").element();
  const label = page.getByText("Snooze thread");
  await userEvent.hover(screen.getByRole("button", { name: "Snooze" }));
  await expect.element(label).toBeVisible();

  // Forced, because a popup that lets the pointer through is a valid fix.
  await userEvent.hover(label, { force: true });
  await commands.pointerWheel(60);

  // Either the list scrolls, or the tooltip gets out of the way of the next notch.
  await vi.waitFor(() => expect(list.scrollTop > 0 || label.query() === null).toBe(true));
});

it("keeps a click-through tooltip open under the pointer and lets the row it covers take the click", async () => {
  const onPick = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="w-64 p-10">
        {["docs-site", "web-shop"].map((name) => (
          <div key={name} data-testid={name} className="h-8" onClick={() => onPick(name)}>
            <SharedTooltipTrigger label={`On ${name} machine`} clickThrough render={<span />}>
              {name}
            </SharedTooltipTrigger>
          </div>
        ))}
      </div>
    </SharedTooltipProvider>,
  );
  await userEvent.hover(screen.getByText("web-shop", { exact: true }));
  const label = page.getByText("On web-shop machine");
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));

  {
    using _timers = fakeTimers();
    await userEvent.hover(label, { force: true });
    expect(screen.getByTestId("docs-site").element().matches(":hover")).toBe(true);
    await act(() => vi.advanceTimersByTime(1_000));
    expect(label.element().closest("[data-open]")).not.toBeNull();
  }

  await userEvent.click(label, { force: true });
  expect(onPick).toHaveBeenCalledExactlyOnceWith("docs-site");
});

it("keeps a tooltip open while the wheel scrolls its own content", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label={
          <div data-testid="links" className="h-16 overflow-y-auto">
            <div className="h-96">Linked pull requests</div>
          </div>
        }
        render={<button type="button" />}
      >
        Badge
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await userEvent.hover(screen.getByRole("button", { name: "Badge" }));
  const links = page.getByTestId("links");
  await expect.element(links).toBeVisible();

  await userEvent.hover(links);
  await commands.pointerWheel(60);

  await vi.waitFor(() => expect(links.element().scrollTop).toBeGreaterThan(0));
  await expect.element(links).toBeVisible();
  expect(links.element().closest("[data-open]")).not.toBeNull();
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

function OpensSaveUnderPointer() {
  const [open, setOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      {open ? (
        <SharedTooltipTrigger
          label="Save to composer"
          render={<button type="button" className="h-10 w-40" />}
        >
          Save
        </SharedTooltipTrigger>
      ) : (
        <button type="button" className="h-10 w-40" onClick={() => setOpen(true)}>
          Cite
        </button>
      )}
    </SharedTooltipProvider>
  );
}

it("waits for the pointer to move before opening on a trigger that appears under it", async () => {
  await using screen = await render(<OpensSaveUnderPointer />);
  {
    using _timers = fakeTimers();
    await userEvent.click(screen.getByRole("button", { name: "Cite" }));
    const save = screen.getByRole("button", { name: "Save" }).element();
    expect(save.matches(":hover")).toBe(true);
    await act(() => vi.advanceTimersByTime(1_000));
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  }

  await userEvent.hover(screen.getByRole("button", { name: "Save" }), {
    position: { x: 10, y: 10 },
  });
  await expect.element(page.getByText("Save to composer")).toBeVisible();
});

it("does not leave a focused trigger's tooltip as loose text after the page for screen readers", async () => {
  await using screen = await render(
    <main>
      <Tooltip>
        <TooltipTrigger>Context</TooltipTrigger>
        <TooltipPopup>91,325 of 1,000,000 tokens</TooltipPopup>
      </Tooltip>
      <p>End of page</p>
    </main>,
  );

  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Context" })).toHaveFocus();
  const details = page.getByText("91,325 of 1,000,000 tokens");
  await expect.element(details).toBeVisible();

  const popup = details.element();
  const end = screen.getByText("End of page").element();
  const followsPage = Boolean(
    end.compareDocumentPosition(popup) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const exposed = popup.closest('[aria-hidden="true"]') === null;
  expect(followsPage && exposed).toBe(false);
});

it("describes a focused trigger with its tooltip, next to the trigger's own description", async () => {
  await using screen = await render(
    <>
      <p id="own">Own hint.</p>
      <Tooltip>
        <TooltipTrigger render={<button type="button" aria-describedby="own" />}>
          Context
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col">
            <span>14,102 cached</span>
            <span>Output: 4</span>
          </div>
        </TooltipPopup>
      </Tooltip>
      <button type="button">Next</button>
    </>,
  );

  const trigger = screen.getByRole("button", { name: "Context" });
  await userEvent.keyboard("{Tab}");
  await expect
    .element(trigger)
    .toHaveAccessibleDescription(/^Own hint\. 14,102 cached ?Output: 4$/);

  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveAccessibleDescription("Own hint.");
});

function DeviceRail({ phoneUnavailableReason }: { phoneUnavailableReason: string | null }) {
  const noop = () => undefined;
  return (
    <div className="relative h-150 w-96">
      <DeviceControlsRail
        platform="ios"
        hostKind="simlock"
        handle={null}
        view={{
          phone: false,
          streaming: true,
          phoneUnavailableReason,
          showPhone: noop,
          showFlat: noop,
          resetView: noop,
          keyboard: null,
          handle: null,
        }}
        controls={{
          detail: null,
          error: null,
          pending: false,
          disabled: true,
          act: async () => false,
          foregroundApp: null,
        }}
        screenshotPending={false}
        onScreenshot={noop}
        toolsOpen={false}
        onTools={noop}
        onFloat={noop}
        onClose={noop}
        onPowerOff={noop}
      />
    </div>
  );
}

it("opens a device rail button's tooltip on hover after its disabled reason clears", async () => {
  await using screen = await render(<DeviceRail phoneUnavailableReason="3D is unavailable" />);
  await screen.rerender(<DeviceRail phoneUnavailableReason={null} />);

  await userEvent.hover(screen.getByRole("button", { name: "3D view" }));
  await expect.element(page.getByText("3D view", { exact: true })).toBeVisible();
});

const workflowMember: RuntimeSubagent = {
  id: "member",
  kind: "workflow_agent",
  title: "Check the links",
  role: null,
  model: null,
  effort: null,
  status: "running",
  activationCount: 1,
  usage: null,
  progress: null,
  lastToolName: null,
  result: null,
  error: null,
  outputFile: null,
  parentAgentId: "workflow",
  agentIndex: 0,
  phaseIndex: null,
  phaseTitle: null,
  attempt: null,
  workflowName: null,
  phases: [],
  runHandles: null,
  childThreadId: null,
  recentActivity: [],
  firstSeenAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  completedAt: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function WorkflowMember({ childThreadId }: { childThreadId: string | null }) {
  return (
    <div className="w-96 p-20">
      <WorkflowOpeningBlock
        opening={{
          messageId: "message",
          script: "agent()",
          name: "links",
          description: null,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          group: {
            workflow: { ...workflowMember, id: "workflow", kind: "workflow", parentAgentId: null },
            phases: [],
            unphasedMembers: [{ ...workflowMember, childThreadId }],
          },
        }}
        environmentId={EnvironmentId.make("environment")}
        onOpenThread={() => undefined}
      />
    </div>
  );
}

it("opens a workflow member's tooltip on hover after the member gets a thread", async () => {
  await using screen = await render(<WorkflowMember childThreadId={null} />);
  await screen.rerender(<WorkflowMember childThreadId="thread" />);

  await userEvent.hover(screen.getByRole("button", { name: "Open Check the links" }));
  // The row shows the title too; the tooltip repeats it.
  await expect.element(page.getByText("Check the links").nth(1)).toBeVisible();
});

it("closes a tooltip when the pointer leaves the page from the trigger's edge", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="p-20">
        <SharedTooltipTrigger label="Copy message" render={<button type="button" />}>
          Copy
        </SharedTooltipTrigger>
      </div>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.hover(trigger);
  await expect.element(page.getByText("Copy message")).toBeVisible();

  const rect = trigger.element().getBoundingClientRect();
  trigger.element().dispatchEvent(
    new PointerEvent("pointerout", {
      bubbles: true,
      pointerType: "mouse",
      clientX: rect.left + rect.width / 2,
      clientY: rect.top,
      relatedTarget: null,
    }),
  );
  await expect.element(page.getByText("Copy message")).not.toBeInTheDocument();
});

import "~/index.css";

import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

import { CollapsedComposerStopAction, ComposerPrimaryActions } from "./ComposerPrimaryActions";

function setup() {
  const onInterrupt = vi.fn();
  const onSend = vi.fn();
  const view = (
    overrides: {
      canOperateThread?: boolean;
      canInterrupt?: boolean;
      hasSendableContent?: boolean;
      runId?: string | null;
    } = {},
  ) => (
    <CollapsedComposerStopAction
      canOperateThread={overrides.canOperateThread ?? true}
      canInterrupt={overrides.canInterrupt ?? true}
      runId={overrides.runId === undefined ? "run" : overrides.runId}
      hasSendableContent={overrides.hasSendableContent ?? false}
      isEditingQueuedMessage={false}
      onInterrupt={onInterrupt}
    >
      <button type="button" onClick={onSend}>
        Send message
      </button>
    </CollapsedComposerStopAction>
  );
  return { onInterrupt, onSend, view };
}

const stopButton = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByRole("button", { name: "Stop generation" });
const stoppingButton = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByRole("button", { name: "Stopping", exact: true });

it("swaps the collapsed composer's send button for Stop while a turn can be stopped", async () => {
  const { onInterrupt, onSend, view } = setup();
  await using screen = await render(view({ hasSendableContent: true }));
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeVisible();
  await screen.rerender(view());
  using _timers = fakeTimers();
  await act(() => (stopButton(screen).element() as HTMLButtonElement).click());
  expect(onInterrupt).toHaveBeenCalledTimes(1);
  expect(stoppingButton(screen).element()).toBeDisabled();
  await screen.rerender(view({ canInterrupt: false }));
  const send = screen.getByRole("button", { name: "Send message" }).element() as HTMLButtonElement;
  await act(() => send.click());
  await act(() => vi.advanceTimersByTime(499));
  await act(() => send.click());
  expect(onSend).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() => send.click());
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Send message" }).element()).toBe(send);
});

it("previews the action the held modifier selects after paste resets shortcut state", async () => {
  const props = {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: true,
    onPreviousPendingQuestion: vi.fn(),
    onSubmitMessage: vi.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  const send = () => screen.getByRole("button", { name: /(Steer|Queue) message/ }).element();
  const modifier = navigator.platform.toLowerCase().includes("mac") ? "metaKey" : "ctrlKey";
  const key = modifier === "metaKey" ? "Meta" : "Control";

  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    window.dispatchEvent(new Event("paste"));
    send().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, [modifier]: true }));
  });
  expect(send()).toHaveAccessibleName("Queue message");

  await act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key })));
  expect(send()).toHaveAccessibleName("Steer message");
});

it("allows retry after ten seconds", async () => {
  const { onInterrupt, view } = setup();
  await using screen = await render(view());
  using _timers = fakeTimers();
  await act(() => (stopButton(screen).element() as HTMLButtonElement).click());
  await act(() => vi.advanceTimersByTime(9_999));
  expect(stoppingButton(screen).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() => (stopButton(screen).element() as HTMLButtonElement).click());
  expect(onInterrupt).toHaveBeenCalledTimes(2);
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const { view } = setup();
  await using screen = await render(view({ runId: "first" }));
  await act(() => (stopButton(screen).element() as HTMLButtonElement).click());
  await screen.rerender(view({ runId: null }));
  expect(stoppingButton(screen).element()).toBeDisabled();
  await screen.rerender(view({ runId: "second" }));
  expect(stopButton(screen).element()).toBeEnabled();
});

it("a double click on Send keeps the turn running and a separate click on Stop ends it", async () => {
  const onInterrupt = vi.fn();
  function FollowUp() {
    const [draft, setDraft] = useState(true);
    return (
      <div className="flex justify-end">
        <CollapsedComposerStopAction
          canOperateThread
          canInterrupt
          runId="run"
          hasSendableContent={draft}
          isEditingQueuedMessage={false}
          onInterrupt={onInterrupt}
        >
          <button type="button" className="size-8" onClick={() => setDraft(false)}>
            Send message
          </button>
        </CollapsedComposerStopAction>
      </div>
    );
  }
  await using screen = await render(<FollowUp />);
  await userEvent.dblClick(screen.getByRole("button", { name: "Send message" }));
  const stop = screen.getByRole("button", { name: "Stop generation" });
  await expect.element(stop).toBeVisible();
  expect(onInterrupt).not.toHaveBeenCalled();
  // Still inside the guard's time limit, but aimed at Stop from elsewhere on the button.
  await userEvent.click(stop, { position: { x: 3, y: 16 } });
  expect(onInterrupt).toHaveBeenCalledTimes(1);
});

import "~/index.css";

import { createRef, type ComponentProps } from "react";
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

import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
  type ComposerStopHandle,
} from "./ComposerPrimaryActions";

function setup() {
  return {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    canInterrupt: true,
    canResume: false,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: false,
    onPreviousPendingQuestion: vi.fn(),
    onInterrupt: vi.fn(),
    onResume: vi.fn(),
    onSubmitMessage: vi.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
}

it.each(["resume", "draft", "question"] as const)(
  "keeps repeat Stop clicks from reaching the action that replaces it (%s)",
  async (mode) => {
    const props = setup();
    const submit = vi.fn();
    const pendingAction =
      mode === "question"
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null;
    const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerPrimaryActions {...props} pendingAction={pendingAction} {...overrides} />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();
    const stop = screen
      .getByRole("button", { name: "Stop generation" })
      .element() as HTMLButtonElement;
    const { x, y, width, height } = stop.getBoundingClientRect();
    const target = () =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    await act(() => stop.click());
    await act(() =>
      (
        screen.getByRole("button", { name: "Stopping", exact: true }).element() as HTMLButtonElement
      ).click(),
    );
    expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    await screen.rerender(
      view({
        isRunning: false,
        canInterrupt: false,
        canResume: true,
        hasSendableContent: mode === "draft",
      }),
    );
    const action = { resume: "Resume thread", draft: "Submit message", question: "Submit" }[mode];
    expect(screen.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
    expect(target()).toBe(screen.getByRole("button", { name: action, exact: true }).element());
    await act(() => {
      for (let i = 0; i < 20; i++) target()?.click();
    });
    await act(() => vi.advanceTimersByTime(499));
    await act(() => target()?.click());
    expect(props.onResume).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    await act(() => target()?.click());
    expect(
      { resume: props.onResume, draft: props.onSubmitMessage, question: submit }[mode],
    ).toHaveBeenCalledTimes(1);
    await screen.rerender(view());
    expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
  },
);

it("keeps the second click of a double-click on Send from reaching Stop", async () => {
  const props = setup();
  const view = (hasSendableContent: boolean) => (
    <form
      style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
      onSubmit={(event) => event.preventDefault()}
    >
      <ComposerPrimaryActions
        {...props}
        followUpBehavior="queue"
        hasSendableContent={hasSendableContent}
      />
    </form>
  );
  await using screen = await render(view(true));
  const send = screen.getByRole("button", { name: "Queue message" });
  const { x, y, width, height } = send.element().getBoundingClientRect();
  const target = () => document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
  // A real press: a scripted click() is a keyboard-style activation, which leaves no pointer here.
  await userEvent.click(send);
  using _timers = fakeTimers();
  expect(props.onSubmitMessage).toHaveBeenCalledTimes(1);
  await screen.rerender(view(false));
  await act(() => vi.advanceTimersByTime(150));
  await act(() => target()?.click());
  expect(props.onInterrupt).not.toHaveBeenCalled();
});

it.each([
  { name: "a slow repeat click", gapMs: 718, act: "click", stops: false },
  { name: "a click once the guard has run out", gapMs: 1000, act: "click", stops: true },
  { name: "a click after the mouse left and came back", gapMs: 718, act: "return", stops: true },
  { name: "a key press on Stop", gapMs: 150, act: "key", stops: true },
  { name: "the stop shortcut", gapMs: 150, act: "shortcut", stops: true },
  { name: "a first click after a keyboard Send", gapMs: 150, act: "keySend", stops: true },
  { name: "a click after Resume", gapMs: 700, act: "resume", stops: true },
] as const)("after a Send, $name stops the run: $stops", async ({ gapMs, act: how, stops }) => {
  const props = setup();
  const stopRef = createRef<ComposerStopHandle>();
  const view = (beforeSwap: boolean) => (
    <form
      style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
      onSubmit={(event) => event.preventDefault()}
    >
      <button type="button">Elsewhere</button>
      <ComposerPrimaryActions
        {...props}
        followUpBehavior="queue"
        hasSendableContent={beforeSwap && how !== "resume"}
        {...(beforeSwap && how === "resume"
          ? { isRunning: false, canInterrupt: false, canResume: true }
          : {})}
        stopRef={stopRef}
      />
    </form>
  );
  await using screen = await render(view(true));
  const send = screen.getByRole("button", {
    name: how === "resume" ? "Resume thread" : "Queue message",
  });
  if (how === "keySend") {
    await userEvent.hover(screen.getByRole("button", { name: "Elsewhere" }));
    await act(() => (send.element() as HTMLButtonElement).focus());
    await userEvent.keyboard(" ");
  } else await userEvent.click(send);
  expect(how === "resume" ? props.onResume : props.onSubmitMessage).toHaveBeenCalledTimes(1);
  using _timers = fakeTimers();
  await screen.rerender(view(false));
  const stop = screen.getByRole("button", { name: "Stop generation" });
  await act(() => vi.advanceTimersByTime(gapMs));
  if (how === "shortcut") await act(() => stopRef.current?.requestStop());
  else if (how === "key") {
    await act(() => (stop.element() as HTMLButtonElement).focus());
    await userEvent.keyboard("{Enter}");
  } else {
    if (how === "return") await userEvent.hover(screen.getByRole("button", { name: "Elsewhere" }));
    await userEvent.click(stop);
  }
  expect(props.onInterrupt).toHaveBeenCalledTimes(stops ? 1 : 0);
  if (stops) return;
  // The guard absorbs one press: a second one inside the window is a decision to stop.
  await act(() => vi.advanceTimersByTime(100));
  await userEvent.click(stop);
  expect(props.onInterrupt).toHaveBeenCalledTimes(1);
});

it("shows a shortcut stop as Stopping without guarding the action that replaces Stop", async () => {
  const props = setup();
  const stopRef = createRef<ComposerStopHandle>();
  await using screen = await render(<ComposerPrimaryActions {...props} stopRef={stopRef} />);
  await act(() => stopRef.current?.requestStop());
  await act(() => stopRef.current?.requestStop());
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  expect(props.onInterrupt).toHaveBeenCalledTimes(1);
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      stopRef={stopRef}
      isRunning={false}
      canInterrupt={false}
      canResume
    />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onResume).toHaveBeenCalledTimes(1);
});

it("allows retry after ten seconds and protects a late stop", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await act(() => vi.advanceTimersByTime(9_999));
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(
    <ComposerPrimaryActions {...props} isRunning={false} canInterrupt={false} canResume />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
  expect(props.onResume).not.toHaveBeenCalled();
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} runId="first" />);
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(<ComposerPrimaryActions {...props} runId={null} />);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(<ComposerPrimaryActions {...props} runId="second" />);
  expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
});

it("swaps the collapsed composer's send button for Stop while a turn can be stopped", async () => {
  const onInterrupt = vi.fn();
  const onSend = vi.fn();
  const collapsed = (overrides: { canInterrupt?: boolean; hasSendableContent?: boolean } = {}) => (
    <CollapsedComposerStopAction
      canOperateThread
      canInterrupt={overrides.canInterrupt ?? true}
      runId="run"
      hasSendableContent={overrides.hasSendableContent ?? false}
      isEditingQueuedMessage={false}
      onInterrupt={onInterrupt}
    >
      <button type="button" onClick={onSend}>
        Send message
      </button>
    </CollapsedComposerStopAction>
  );
  await using screen = await render(collapsed({ hasSendableContent: true }));
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeVisible();
  await screen.rerender(collapsed());
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  expect(onInterrupt).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(collapsed({ canInterrupt: false }));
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
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} hasSendableContent />);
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

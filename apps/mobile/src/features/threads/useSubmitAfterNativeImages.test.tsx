import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";

function setup() {
  const root = createRoot(document.createElement("div"));
  let queue: ReturnType<typeof useSubmitAfterNativeImages>;
  let generation = 0;
  let blocked = false;
  let approvals: Array<{ requestId: RuntimeRequestId }> = [];
  const onSubmit = vi.fn();
  const preparations: Array<(success: boolean) => void> = [];
  const onPasteImages = () => new Promise<boolean>((resolve) => preparations.push(resolve));
  function Probe() {
    const current = useSubmitAfterNativeImages({
      draftKey: "draft",
      readResetGeneration: () => generation,
      blocked,
      approvals,
      onPasteImages,
      onSubmit: (action, keepFocus) => {
        if (!blocked) onSubmit(action, keepFocus);
      },
    });
    useLayoutEffect(() => {
      queue = current;
    });
    return null;
  }
  const render = () => act(() => root.render(<Probe />));
  render();
  return {
    get queue() {
      return queue!;
    },
    onSubmit,
    setBlocked(value: boolean) {
      blocked = value;
      render();
    },
    setApprovals(ids: string[]) {
      approvals = ids.map((id) => ({ requestId: RuntimeRequestId.make(id) }));
      render();
      return approvals;
    },
    reset() {
      generation += 1;
      render();
    },
    async finish(success: boolean) {
      await act(async () => {
        preparations.shift()!(success);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("keeps the draft unsent when an accepted paste fails", async () => {
  using state = setup();
  const release = state.queue.afterDictation("queue");
  const finishContext = state.queue.beginContextPaste();
  act(() => finishContext(false));
  act(release);
  expect(state.onSubmit).not.toHaveBeenCalled();
  const releaseText = state.queue.afterDictation();
  await act(async () => {
    const finishText = state.queue.beginTextPaste();
    releaseText();
    finishText(false);
  });
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.queue.imagesPending(1);
  expect(state.queue.deferSend()).toBe(true);
  act(() => state.queue.imagesPending(-1));
  expect(state.onSubmit).not.toHaveBeenCalled();
  const paste = state.queue.pasteImages(["image"]);
  expect(state.queue.deferSend()).toBe(true);
  await state.finish(false);
  await paste;
  expect(state.onSubmit).not.toHaveBeenCalled();

  const first = state.queue.pasteImages(["failed"]);
  const second = state.queue.pasteImages(["successful"]);
  state.queue.deferSend();
  await state.finish(false);
  await state.finish(true);
  await Promise.all([first, second]);
  expect(state.onSubmit).not.toHaveBeenCalled();

  const retry = state.queue.pasteImages(["retry"]);
  state.queue.deferSend();
  await state.finish(true);
  await retry;
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

it("sends once when dictation and pastes finish on the original draft", async () => {
  using state = setup();
  const release = state.queue.afterDictation("steer");
  const finishContext = state.queue.beginContextPaste();
  act(release);
  expect(state.onSubmit).not.toHaveBeenCalled();
  act(() => finishContext(true));
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer", undefined);
  state.onSubmit.mockClear();
  const stale = state.queue.afterDictation();
  const finishStale = state.queue.beginContextPaste();
  act(stale);
  state.reset();
  expect(state.queue.deferSend()).toBe(false);
  const next = state.queue.beginContextPaste();
  act(() => finishStale(false));
  expect(state.queue.isPending()).toBe(true);
  act(() => next(true));
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.queue.imagesPending(2);
  expect(state.queue.deferSend("queue")).toBe(true);
  const first = state.queue.pasteImages(["first"]);
  const second = state.queue.pasteImages(["second"]);
  state.queue.deferSend("steer");
  await state.finish(true);
  act(() => state.queue.imagesPending(-2));
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.setBlocked(true);
  await state.finish(true);
  await Promise.all([first, second]);
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.setBlocked(false);
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer", undefined);
  state.setBlocked(true);
  state.setBlocked(false);
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

it("keeps a dictated draft unsent when another approval arrived after Send", () => {
  using state = setup();
  const release = state.queue.afterDictation("steer", state.setApprovals(["a"]), true);
  state.setApprovals(["b"]);
  act(release);
  expect(state.onSubmit).not.toHaveBeenCalled();

  act(state.queue.afterDictation("steer", state.setApprovals(["b"]), true));
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer", true);
});

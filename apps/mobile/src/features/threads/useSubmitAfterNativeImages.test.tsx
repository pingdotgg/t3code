import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";

function setup() {
  const root = createRoot(document.createElement("div"));
  let queue: ReturnType<typeof useSubmitAfterNativeImages>;
  let generation = 0;
  let blocked = false;
  const onSubmit = vi.fn();
  const preparations: Array<(success: boolean) => void> = [];
  const onPasteImages = () => new Promise<boolean>((resolve) => preparations.push(resolve));
  function Probe() {
    const current = useSubmitAfterNativeImages({
      draftKey: "draft",
      readResetGeneration: () => generation,
      blocked,
      onPasteImages,
      onSubmit: (action) => {
        if (!blocked) onSubmit(action);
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
  const release = state.queue.afterDictation("queue", vi.fn());
  const finishContext = state.queue.beginContextPaste();
  act(() => finishContext(false));
  act(() => release(false));
  expect(state.onSubmit).not.toHaveBeenCalled();
  const releaseText = state.queue.afterDictation(undefined, vi.fn());
  await act(async () => {
    const finishText = state.queue.beginTextPaste();
    releaseText(false);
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
  const release = state.queue.afterDictation("steer", vi.fn());
  const finishContext = state.queue.beginContextPaste();
  act(() => release(false));
  expect(state.onSubmit).not.toHaveBeenCalled();
  act(() => finishContext(true));
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer");
  state.onSubmit.mockClear();
  const stale = state.queue.afterDictation(undefined, vi.fn());
  const finishStale = state.queue.beginContextPaste();
  act(() => stale(false));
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
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer");
  state.setBlocked(true);
  state.setBlocked(false);
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

// regression: #66795
it("hands a dictated send to the off-screen sender once its composer unmounted", () => {
  const sendOffScreen = vi.fn();
  const state = setup();
  const release = state.queue.afterDictation("steer", sendOffScreen);
  state[Symbol.dispose]();
  release(true);
  expect(sendOffScreen).toHaveBeenCalledExactlyOnceWith("steer");
  expect(state.onSubmit).not.toHaveBeenCalled();
});

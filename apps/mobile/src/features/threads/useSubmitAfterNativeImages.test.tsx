import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { SLOW_ATTACHMENT_NOTICE_MS } from "@t3tools/client-runtime/state/attachments";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  slowAttachmentLoadsAtom,
  stopWaitingForAttachments,
} from "../../state/slowAttachmentLoads";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";

const noticeShown = () => appAtomRegistry.get(slowAttachmentLoadsAtom).draft === true;

function setup() {
  const root = createRoot(document.createElement("div"));
  let queue: ReturnType<typeof useSubmitAfterNativeImages>;
  let generation = 0;
  let blocked = false;
  const onSubmit = vi.fn();
  const onDiscardImages = vi.fn();
  const preparations: Array<(success: boolean) => void> = [];
  const onPasteImages = vi.fn(
    (_uris: ReadonlyArray<string>) => new Promise<boolean>((resolve) => preparations.push(resolve)),
  );
  function Probe() {
    const current = useSubmitAfterNativeImages({
      draftKey: "draft",
      readResetGeneration: () => generation,
      blocked,
      onPasteImages,
      onDiscardImages,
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
    onPasteImages,
    onDiscardImages,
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
  state.queue.imagesPending(1, 1);
  expect(state.queue.deferSend()).toBe(true);
  act(() => state.queue.imagesPending(-1, 1));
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
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer");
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
  state.queue.imagesPending(2, 1);
  expect(state.queue.deferSend("queue")).toBe(true);
  const first = state.queue.pasteImages(["first"], 1);
  const second = state.queue.pasteImages(["second"], 1);
  state.queue.deferSend("steer");
  await state.finish(true);
  act(() => state.queue.imagesPending(-2, 1));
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

it("keeps a later paste holding the send after the user stops waiting for an earlier one", async () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => void vi.useRealTimers() };
  using state = setup();
  act(() => state.queue.imagesPending(1, 1));
  act(() => vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS));
  expect(noticeShown()).toBe(true);
  expect(state.queue.deferSend()).toBe(true);
  act(() => stopWaitingForAttachments("draft"));
  expect(noticeShown()).toBe(false);
  expect(state.queue.pendingImages).toBe(0);
  expect(state.queue.isPending()).toBe(false);
  expect(state.onSubmit).not.toHaveBeenCalled();

  act(() => state.queue.imagesPending(1, 2));
  expect(state.queue.deferSend()).toBe(true);
  // The abandoned paste delivers after all: none of it may count for the paste still loading.
  await act(async () => state.queue.pasteImages(["abandoned"], 1));
  act(() => state.queue.imagesPending(-1, 1));
  expect(state.onDiscardImages).toHaveBeenCalledExactlyOnceWith(["abandoned"]);
  expect(state.onPasteImages).not.toHaveBeenCalled();
  expect(state.queue.pendingImages).toBe(1);
  expect(state.onSubmit).not.toHaveBeenCalled();

  const wanted = state.queue.pasteImages(["wanted"], 2);
  act(() => state.queue.imagesPending(-1, 2));
  expect(state.onSubmit).not.toHaveBeenCalled();
  await state.finish(true);
  await wanted;
  expect(state.onPasteImages).toHaveBeenCalledExactlyOnceWith(["wanted"]);
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

it("says nothing about a paste whose draft was reset, and still sends after a slow one", async () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => void vi.useRealTimers() };
  using state = setup();
  act(() => state.queue.imagesPending(1, 1));
  act(() => vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS - 1));
  state.reset();
  act(() => vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS));
  expect(noticeShown()).toBe(false);

  act(() => state.queue.imagesPending(1, 2));
  expect(state.queue.deferSend()).toBe(true);
  act(() => vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS * 2));
  expect(noticeShown()).toBe(true);
  const slow = state.queue.pasteImages(["slow"], 2);
  act(() => state.queue.imagesPending(-1, 2));
  expect(noticeShown()).toBe(false);
  await state.finish(true);
  await slow;
  expect(state.onSubmit).toHaveBeenCalledOnce();
});
